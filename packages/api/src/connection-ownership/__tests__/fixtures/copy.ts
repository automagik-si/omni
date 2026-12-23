/** One Omni copy as the tests see it: a pool, a lease store, the ownership loop and one fake socket channel. */
import { ChannelRegistry } from '@omni/channel-sdk';
import { createDbHandle } from '@omni/db';
import { __createPluginStorageForTest } from '../../../plugins/storage';
import { LeaseStore } from '../../lease-store';
import { connectUnlessHeld, ownPlugin } from '../../owned-plugin';
import { ConnectionOwnership, type OwnershipClock, type OwnershipTimings } from '../../ownership';
import { FakeSocketPlugin, fakeContext } from './fake-channel';

/** 3 s lease, renewed every 0.4 s, given up locally 1 s before the database lets anyone else have it. */
export const FAST: OwnershipTimings = { ttlMs: 3_000, renewMs: 400, marginMs: 1_000 };

export interface CopyOptions {
  name: string;
  dbUrl: string;
  platformUrl: string;
  shared?: boolean;
  clock?: OwnershipClock;
  timings?: OwnershipTimings;
  /** Whether the copy picks up free connections by itself, as the instance monitor does. */
  claims?: boolean;
}

export async function startCopy(options: CopyOptions) {
  const { name, dbUrl, platformUrl, shared = true, clock, timings = FAST, claims = false } = options;
  const handle = createDbHandle({ url: dbUrl, maxConnections: 3 });
  const store = new LeaseStore(handle.db, { id: crypto.randomUUID(), name, shared }, timings.ttlMs);
  const ownership = new ConnectionOwnership({ store, timings, clock });
  const raw = new FakeSocketPlugin(platformUrl, name);
  await raw.initialize(
    fakeContext({
      storage: __createPluginStorageForTest(handle.db, 'fake', (instanceId) => ownership.fenceOf(instanceId)),
      connectionGuard: ownership,
    }),
  );
  const registry = new ChannelRegistry();
  registry.register(raw);
  registry.setDecorator((plugin) => ownPlugin(plugin, ownership));
  const plugin = registry.get('discord') as unknown as FakeSocketPlugin;
  const config = (instanceId: string, over: Record<string, unknown> = {}) => ({
    instanceId,
    credentials: {},
    options: over,
  });
  if (claims) {
    ownership.onClaimable((ids) => {
      for (const id of ids) void connectUnlessHeld(plugin, id, config(id)).catch(() => {});
    });
  }
  ownership.start();
  return {
    name,
    raw,
    plugin,
    registry,
    ownership,
    store,
    db: handle.db,
    connect: (instanceId: string, over?: Record<string, unknown>) =>
      plugin.connect(instanceId, config(instanceId, over)),
    /** What index.ts does on SIGTERM. */
    async shutdown() {
      ownership.drain();
      await raw.destroy();
      await ownership.handBack();
      await handle.close();
    },
    /** End the test's copy without the courtesy of handing anything back. */
    async abandon() {
      ownership.drain();
      for (const id of [...raw.sockets.keys()]) await raw.disconnect(id);
      await ownership.stop();
      await handle.close();
    },
  };
}
export type Copy = Awaited<ReturnType<typeof startCopy>>;
