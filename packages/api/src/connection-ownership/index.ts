/** Starts connection ownership for this process. See `ownership.ts` for the protocol. */

import { hostname } from 'node:os';
import { type Database, createDbHandle } from '@omni/db';
import { LeaseStore } from './lease-store';
import { ConnectionOwnership, DEFAULT_TIMINGS } from './ownership';

export { ConnectionOwnership, isConnectionNotOwned, isUntriedRefusal } from './ownership';
export { multiCopyWarning, readMultiCopy } from './multi-copy';
export { assertNotElsewhere, connectUnlessHeld, connectionIsHere, heldElsewhere, ownPlugin } from './owned-plugin';

export interface StartedOwnership {
  ownership: ConnectionOwnership;
  /** Close what ownership opened. After {@link ConnectionOwnership.handBack}. */
  close(): Promise<void>;
}

export function startConnectionOwnership(db: Database, databaseUrl: string, shared: boolean): StartedOwnership {
  // With several copies a renewal that queues behind a busy pool can cost the connection, so leases
  // get connections of their own. Alone nothing depends on their timing, and nothing extra is opened.
  const leases = shared ? createDbHandle({ url: databaseUrl, maxConnections: 2 }) : null;
  const store = new LeaseStore(
    leases?.db ?? db,
    { id: crypto.randomUUID(), name: `${hostname()}:${process.pid}`.slice(0, 255), shared },
    DEFAULT_TIMINGS.ttlMs,
  );
  const ownership = new ConnectionOwnership({ store });
  ownership.start();
  return { ownership, close: async () => leases?.close() };
}
