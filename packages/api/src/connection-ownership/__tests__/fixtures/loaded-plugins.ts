/**
 * Run by loading-postgres.test.ts in a process of its own: the channel registry and the plugin storage are
 * process-wide. What `loadChannelPlugins` hands out must be wrapped, guarded and storing under the lease,
 * for plugins that are bundled and for those found on disk.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChannelRegistry, channelRegistry } from '@omni/channel-sdk';
import type { EventBus } from '@omni/core';
import { createDbHandle, instanceConnectionLeases } from '@omni/db';
import { eq, sql } from 'drizzle-orm';
import { startConnectionOwnership } from '../..';
import { loadChannelPlugins } from '../../../plugins/loader';
import { FakePlatform, FakeSocketPlugin, until } from './fake-channel';

const dbUrl = process.env.LOADED_PLUGINS_DB_URL ?? '';
const NOT_OWNED = { code: 'CONNECTION_NOT_OWNED' };

describe('plugins from loadChannelPlugins', () => {
  const handle = createDbHandle({ url: dbUrl, maxConnections: 3 });
  const started = startConnectionOwnership(handle.db, dbUrl, false);
  const eventBus = { publish: async () => ({ id: 'none', sequence: 0, stream: 'none' }) } as unknown as EventBus;
  const platform = new FakePlatform();
  let packagesDir: string;

  beforeAll(async () => {
    packagesDir = await mkdtemp(join(tmpdir(), 'channels-'));
    await mkdir(join(packagesDir, 'channel-fake/src'), { recursive: true });
    await writeFile(join(packagesDir, 'channel-fake/package.json'), '{"name":"channel-fake"}');
    await writeFile(
      join(packagesDir, 'channel-fake/src/index.ts'),
      `import { FakeSocketPlugin } from ${JSON.stringify(join(import.meta.dir, 'fake-channel.ts'))};
       export default new FakeSocketPlugin(${JSON.stringify(platform.url)}, 'found');`,
    );
  });
  afterEach(async () => {
    await channelRegistry.unregister('discord');
  });
  afterAll(async () => {
    await started.ownership.stop();
    await started.close();
    await handle.close();
    await platform.stop();
    await rm(packagesDir, { recursive: true });
  });

  const load = () => loadChannelPlugins({ eventBus, db: handle.db, ownership: started.ownership, packagesDir });
  const ways: Array<[string, () => Promise<{ registry: ChannelRegistry; raw: FakeSocketPlugin }>]> = [
    [
      'bundled',
      async () => {
        const raw = new FakeSocketPlugin(platform.url, 'bundled');
        channelRegistry.register(raw);
        return { registry: (await load()).registry, raw };
      },
    ],
    [
      'found',
      async () => {
        const { registry } = await load();
        return { registry, raw: (await import(join(packagesDir, 'channel-fake/src/index.ts'))).default };
      },
    ],
  ];

  for (const [way, loaded] of ways) {
    test(`${way}: opened, used and stored under the lease`, async () => {
      const id = crypto.randomUUID();
      const { registry, raw } = await loaded();
      const plugin = registry.get('discord') as unknown as FakeSocketPlugin;
      const config = { instanceId: id, credentials: {} };

      // Guarded: the plugin itself, past the wrapper, opens and uses nothing without a lease.
      await expect(raw.connect(id, config)).rejects.toMatchObject(NOT_OWNED);
      await expect(raw.fetchBlocklist(id)).rejects.toMatchObject(NOT_OWNED);
      expect(platform.sockets(id)).toEqual([]);

      // Wrapped: a connect takes the lease.
      await plugin.connect(id, config);
      const lease = eq(instanceConnectionLeases.instanceId, id);
      expect(await handle.db.select().from(instanceConnectionLeases).where(lease)).toHaveLength(1);
      expect(platform.sockets(id)).toEqual([way]);
      await raw.sessions.get(id)?.set('key', 1);

      // Stored under the lease: once another process has it a write is refused, and that ends the connection.
      await handle.db.execute(sql`
        UPDATE instance_connection_leases SET fence = DEFAULT, holder_id = ${crypto.randomUUID()}::uuid,
          holder_name = 'other', holder_started_at = now() WHERE instance_id = ${id}`);
      await expect(raw.sessions.get(id)?.set('key', 2) as Promise<void>).rejects.toMatchObject(NOT_OWNED);
      await until('the socket is closed', () => platform.sockets(id).length === 0, 1_000);
      const send = plugin.sendMessage(id, { to: 'x', content: { type: 'text', text: 'late' } });
      await expect(send).rejects.toMatchObject({ ...NOT_OWNED, context: { retryable: true } });
      expect(await raw.sessions.get(id)?.get<number>('key')).toBe(1);
    });
  }
});
