/**
 * What a restart replays, over real PostgreSQL (#1789).
 *
 * `last_seen_at` was only written on connect and on disconnect, so after a
 * restart the replay window reached back to the previous connect. A chat that
 * ended on the person's own message has no reply after it, so that message was
 * dispatched again, hours later.
 *
 * Set `OMNI_G4_POSTGRES_URL` to a DISPOSABLE superuser URL; `scripts/pg-gate.ts`
 * does that for you. No ambient `DATABASE_URL` is read.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { ChannelRegistry } from '@omni/channel-sdk';
import type { EventBus } from '@omni/core';
import { type Database, agents, chats, createDbHandle, instances, messages } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { type SQL, eq } from 'drizzle-orm';
import { InstanceMonitor } from '../../plugins/instance-monitor';
import { currentTenantScope } from '../../tenancy/tenant-scope';
import { AgentReplayService } from '../agent-replay';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl.length > 0 ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

const MINUTE = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

postgresDescribe('reconnect replay window (real PostgreSQL)', () => {
  const dbName = `omni_1789_replay_${crypto.randomUUID().replaceAll('-', '')}`;
  let close: () => Promise<void>;
  let db: Database;
  let instanceId: string;
  let replayed: string[];
  let fromHistory: string[];
  let bus: EventBus;

  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName), maxConnections: 2 });
    close = handle.close;
    db = handle.db;
  });

  afterAll(async () => {
    await close?.().catch(() => undefined);
    dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
  });

  beforeEach(async () => {
    replayed = [];
    fromHistory = [];
    bus = {
      publish: async (_type: string, payload: { externalId: string; rawPayload?: Record<string, unknown> }) => {
        replayed.push(payload.externalId);
        if (payload.rawPayload?.isHistorySync === true) fromHistory.push(payload.externalId);
        return { id: crypto.randomUUID() };
      },
    } as unknown as EventBus;
    const [agent] = await db
      .insert(agents)
      .values({ name: `agent-${crypto.randomUUID()}`, provider: 'claude' })
      .returning();
    const [instance] = await db
      .insert(instances)
      .values({
        name: `flow-${crypto.randomUUID()}`,
        channel: 'asc-flow',
        isActive: true,
        agentId: agent?.id,
        // The previous connect, twelve hours before the restart.
        lastSeenAt: ago(12 * 60),
      })
      .returning();
    instanceId = instance?.id as string;
  });

  /** One unanswered message in a chat of its own. */
  async function unanswered(externalId: string, at: Date, source: 'realtime' | 'sync' = 'realtime'): Promise<void> {
    const [chat] = await db
      .insert(chats)
      .values({ instanceId, externalId: `chat-${externalId}`, chatType: 'dm', channel: 'asc-flow' })
      .returning();
    await db.insert(messages).values({
      chatId: chat?.id as string,
      externalId,
      source,
      messageType: 'text',
      textContent: 'hello',
      platformTimestamp: at,
      isFromMe: false,
    });
  }

  /** One health check of a process whose channel has been in `state` since `since`. */
  async function healthCheck(state: string, since: Date): Promise<void> {
    const registry = {
      get: () => ({ getStatus: async () => ({ state, since }) }),
    } as unknown as ChannelRegistry;
    await new InstanceMonitor(db, registry, { autoReconnect: false }).runHealthCheck();
  }

  /** The database, losing its connection once the instance is read and the messages are not. */
  function failingPage(): Database {
    let reads = 0;
    return new Proxy(db, {
      get(target, key) {
        if (key === 'select' && ++reads === 2) throw new Error('connection lost');
        return Reflect.get(target, key);
      },
    });
  }

  const lastSeen = async () =>
    (await db.select({ at: instances.lastSeenAt }).from(instances).where(eq(instances.id, instanceId)))[0]?.at;

  test('a restart does not replay a message the connected process already had, only a recent one', async () => {
    await unanswered('closed-hours-ago', ago(180));
    await unanswered('in-flight', ago(1));

    await healthCheck('connected', ago(12 * 60));
    await new AgentReplayService(db, bus).onInstanceConnect(instanceId);

    expect(replayed).toEqual(['in-flight']);
  });

  test('a replayed message still says that it came from history, whoever stored it (#1901)', async () => {
    await unanswered('from-a-sync-job', ago(2), 'sync');
    await unanswered('live', ago(1));

    await new AgentReplayService(db, bus).onInstanceConnect(instanceId);

    expect(replayed).toEqual(['from-a-sync-job', 'live']);
    expect(fromHistory).toEqual(['from-a-sync-job']);
  });

  test('messages from an outage are still replayed: a fresh connect does not move the window', async () => {
    await unanswered('during-outage', ago(60));

    await healthCheck('connected', new Date());
    await healthCheck('disconnected', ago(120));
    await new AgentReplayService(db, bus).onInstanceConnect(instanceId);

    expect(replayed).toEqual(['during-outage']);
  });

  test('an outage whose replay failed stays in the window for the next connect', async () => {
    await unanswered('during-outage', ago(60));

    await new AgentReplayService(failingPage(), bus).onInstanceConnect(instanceId);
    expect(replayed).toEqual([]);
    await healthCheck('connected', ago(11));
    await new AgentReplayService(db, bus).onInstanceConnect(instanceId);

    expect(replayed).toEqual(['during-outage']);

    // Recovered: the health check moves the window again.
    await db
      .update(instances)
      .set({ lastSeenAt: ago(60) })
      .where(eq(instances.id, instanceId));
    await healthCheck('connected', ago(60));
    expect((await lastSeen())?.getTime()).toBeGreaterThan(ago(11).getTime());
  });

  test('an older replay that ends late does not hide that the latest one failed', async () => {
    const start = Date.now();
    const at = (ms: number) => new Date(start + ms);
    let resume = () => {};
    let paused = () => {};
    const isPaused = new Promise<void>((resolve) => {
      paused = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const slowBus = {
      publish: async () => {
        paused();
        await resumed;
        return { id: crypto.randomUUID() };
      },
    } as unknown as EventBus;
    try {
      setSystemTime(at(0));
      await unanswered('older', ago(60));
      const older = new AgentReplayService(db, slowBus).onInstanceConnect(instanceId);
      await isPaused;

      setSystemTime(at(1000));
      await new AgentReplayService(db, bus).updateLastSeenAt(instanceId); // the disconnect
      await unanswered('during-outage', at(2000));
      setSystemTime(at(3000));
      const latest = new AgentReplayService(failingPage(), bus).onInstanceConnect(instanceId);
      resume();
      await Promise.all([older, latest]);

      setSystemTime(at(3000 + 11 * MINUTE));
      await healthCheck('connected', at(3000));
      await new AgentReplayService(db, bus).onInstanceConnect(instanceId);
      expect(replayed).toEqual(['during-outage']);
    } finally {
      setSystemTime();
    }
  });

  test('a connect during a replay starts its own only after the first has written last_seen_at', async () => {
    let release = () => {};
    let writing = () => {};
    const isWriting = new Promise<void>((resolve) => {
      writing = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const slowWrite = new Proxy(db, {
      get(target, key) {
        if (key !== 'update') return Reflect.get(target, key);
        return () => ({
          set: (values: { lastSeenAt: Date }) => ({
            where: async (condition: SQL) => {
              writing();
              await released;
              await target.update(instances).set(values).where(condition);
              order.push('first wrote');
            },
          }),
        });
      },
    });
    const watched = new Proxy(db, {
      get(target, key) {
        if (key === 'select' && order.at(-1) !== 'second read') order.push('second read');
        return Reflect.get(target, key);
      },
    });
    const first = new AgentReplayService(slowWrite, bus).onInstanceConnect(instanceId);
    await isWriting;
    const second = new AgentReplayService(watched, bus).onInstanceConnect(instanceId);
    // Time enough for a second replay that does not wait to read and to write.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const secondStart = Date.now();
    release();
    await Promise.all([first, second]);

    expect(order).toEqual(['first wrote', 'second read']);
    expect((await lastSeen())?.getTime()).toBeGreaterThanOrEqual(secondStart);
  });

  test('the write runs as the tenant on the row, not the one the owner registry may have dropped', async () => {
    const tenantId = crypto.randomUUID();
    let scope: string | null | undefined;
    const row = {
      id: instanceId,
      name: 'flow',
      channel: 'asc-flow',
      ownerIdentifier: null,
      tenantId,
      lastSeenAt: ago(30),
    };
    const rowDb = {
      select: () => ({ from: () => ({ where: async () => [row] }) }),
      transaction: async (work: (tx: unknown) => Promise<unknown>) => work(rowDb),
      execute: async () => [],
      update: () => {
        scope = currentTenantScope()?.tenantId;
        return { set: () => ({ where: async () => undefined }) };
      },
    };
    const registry = {
      get: () => ({ getStatus: async () => ({ state: 'connected', since: ago(60) }) }),
    } as unknown as ChannelRegistry;
    const monitor = new InstanceMonitor(rowDb as unknown as Database, registry, { autoReconnect: false });
    Object.assign(monitor, { tenantOf: () => null });
    await monitor.runHealthCheck();
    expect(scope).toBe(tenantId);
  });

  test('a health check never moves last_seen_at backward', async () => {
    const recent = ago(1);
    await db.update(instances).set({ lastSeenAt: recent }).where(eq(instances.id, instanceId));
    await healthCheck('connected', ago(12 * 60));
    expect((await lastSeen())?.getTime()).toBe(recent.getTime());
  });
});
